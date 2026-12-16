// src/ui/contextMenu.js
// Menú contextual nativo de PC (clic derecho) para archivos y fichas de vídeo:
// - Opción de descargar archivo (con barra de progreso)
// - Opción de mostrar y abrir en Telegram (enlace directo al mensaje)
// - Opción de reenviar o subida rápida a canal tgstorage con caption enriquecido y nombre editable

import { EXT_CHANNEL_TITLES_CACHE, hideExternalFiles, unhideExternalFiles, isExternalFileHiddenSync } from './externalTitlesCache.js';
import { isExternalTitle } from '../library/titles.js';
import bigInt from 'big-integer';
import { ensureConnected } from '../core/telegram.js';
import { parseEpisode, parseCaption, identifiedMediaKind } from '../library/parse.js';
import { startUploadTask, updateUploadTask, isTaskCancelled, waitIfPaused, setTaskSource } from './uploadTasks.js';
import { buildTelegramMessageLink, fetchTelegramMessageForLink } from './downloadSource.js';
import { createTaskQueue } from './taskQueue.js';
import { extractTitleAndYear, extractTitlesFromCaption } from '../metadata/tmdb.js';
import { showMetadataModal } from './metadataModal.js';
import { createKV } from '../core/kv.js';
import { removeOverrides } from '../metadata/overrides.js';
import { refreshCaptionsFromTelegram } from '../sync/libraryIndex.js';
import { showEditCaptionModal } from './editCaptionModal.js';
import { showForwardModal } from './forwardModal.js';
import { isMultiPartDownloadFile, canDownloadMultiPart, downloadMultiPartFile, MULTIPART_DOWNLOAD_WARNING } from './multiPartDownload.js';

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '0 B';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * Resuelve de forma robusta la entidad InputPeer de un canal o grupo de Telegram.
 */
async function resolvePeer(client, tg, target) {
  if (!target) throw new Error("Canal no especificado para resolver peer");
  if (target.className?.startsWith("InputPeer") || target._ === "inputPeerChannel" || target._ === "inputPeerChat") {
    return target;
  }
  if (target.entity) return target.entity;
  if (tg?.peerOf && typeof target === "object" && (target.accessHash || target.hash)) {
    try {
      const p = tg.peerOf(target);
      if (p) return p;
    } catch (_) {}
  }
  const rawId = String(typeof target === "object" ? (target.tgChannelId || target.channelId || target.id || "") : target).split("_top_")[0].trim();
  if (!rawId) throw new Error("ID de canal no válido");

  if (client?.getInputEntity) {
    try {
      return await client.getInputEntity(rawId);
    } catch (_) {
      try {
        const clean = rawId.replace(/^-100/, "").replace(/^-/, "");
        return await client.getInputEntity(`-100${clean}`);
      } catch (err) {
        if (tg?.peerOf) {
          const clean = rawId.replace(/^-100/, "").replace(/^-/, "");
          return tg.peerOf({ id: clean, accessHash: typeof target === "object" ? (target.accessHash || target.hash) : "0" });
        }
        throw new Error(`No se pudo resolver el canal en Telegram: ${err.message || String(err)}`);
      }
    }
  }
  throw new Error("Cliente Telegram no disponible para resolver el canal");
}

function ensureProgressBar() {
  return document.getElementById('admin-global-upload-bar');
}

function setProgressBar(_bar, { id, title, status, percent = 0, done = false, error = false }) {
  if (!id) return;
  updateUploadTask(id, { title, status, percent, done, error });
}

/**
 * Descarga directamente por fragmentos con iterDownload a velocidad máxima y bajo consumo de memoria RAM.
 */
async function downloadTelegramFile(client, tg, file, { onProgress, isCancelled, waitIfPaused: waitPaused } = {}) {
  // Vídeos subidos en partes: se unen y se escriben en disco (solo Chrome/Edge de escritorio)
  if (isMultiPartDownloadFile(file)) {
    return downloadMultiPartFile(client, () => resolvePeer(client, tg, file.channel || file.channelId), file, { onProgress, isCancelled, waitIfPaused: waitPaused });
  }
  const filename = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
  const totalSize = Number(file.size) || 0;

  const peer = await resolvePeer(client, tg, file.channel || file.channelId);
  const [msg] = await client.getMessages(peer, { ids: [file.messageId] });
  if (!msg || !msg.media) throw new Error('No se encontró el mensaje o archivo en Telegram');

  if (typeof ensureConnected === 'function') {
    await ensureConnected(client);
  }

  const doc = msg.document || msg.media?.document;
  const mime = file.mimeType || doc?.mimeType || 'video/mp4';
  const fileSize = totalSize || Number(doc?.size) || 0;

  let writableStream = null;
  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    try {
      const ext = (filename.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'mp4').toLowerCase();
      const mimeByExt = {
        mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska',
        avi: 'video/x-msvideo', mov: 'video/quicktime', webm: 'video/webm',
        mpeg: 'video/mpeg', mpg: 'video/mpeg', ts: 'video/mp2t',
      };
      const mimeType = mime || mimeByExt[ext] || 'application/octet-stream';
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Archivo de vídeo', accept: { [mimeType]: [`.${ext}`] } }],
      });
      writableStream = await handle.createWritable();
    } catch (pickerErr) {
      if (pickerErr?.name === 'AbortError') return { cancelled: true };
      console.warn('[contextMenu] No se pudo abrir el selector de destino nativo:', pickerErr);
    }
  }

  const chunks = writableStream ? null : [];
  let downloadedBytes = 0;
  const startTime = Date.now();
  let lastSpeedTime = startTime;
  let lastSpeedBytes = 0;
  let speedStr = '';
  let etaStr = '';

  const partSize = 512 * 1024;
  const iter = client.iterDownload({
    file: msg.media,
    offset: bigInt(0),
    requestSize: partSize,
    fileSize: bigInt(fileSize),
    msgData: msg.inputChat ? [msg.inputChat, msg.id] : undefined,
  });

  try {
    for await (const chunk of iter) {
      if (typeof isCancelled === 'function' && isCancelled()) {
        throw new Error('Descarga cancelada por el usuario');
      }
      // Pausa (botón «Pausar» o tarea desforzada): no se piden más bloques hasta reanudar
      if (typeof waitPaused === 'function') {
        const before = Date.now();
        await waitPaused();
        if (Date.now() - before > 500) { lastSpeedTime = Date.now(); lastSpeedBytes = downloadedBytes; }
        if (typeof isCancelled === 'function' && isCancelled()) {
          throw new Error('Descarga cancelada por el usuario');
        }
      }
      const len = chunk.length || chunk.byteLength || 0;
      downloadedBytes += len;

      if (writableStream) {
        await writableStream.write(chunk);
      } else {
        chunks.push(chunk);
      }

      const now = Date.now();
      const elapsed = (now - lastSpeedTime) / 1000;
      if (elapsed >= 0.75) {
        const speed = (downloadedBytes - lastSpeedBytes) / elapsed;
        lastSpeedTime = now;
        lastSpeedBytes = downloadedBytes;
        speedStr = `${formatBytes(speed)}/s`;
        const remBytes = Math.max(0, fileSize - downloadedBytes);
        const remSec = speed > 0 ? Math.ceil(remBytes / speed) : 0;
        etaStr = remSec >= 60 ? `${Math.floor(remSec / 60)}m ${remSec % 60}s` : `${remSec}s`;
      }

      if (typeof onProgress === 'function') {
        const pct = fileSize > 0 ? Math.min(99, Math.round((downloadedBytes / fileSize) * 100)) : 0;
        onProgress(downloadedBytes, fileSize, pct, speedStr, etaStr);
      }
    }

    if (writableStream) {
      await writableStream.close();
    } else if (chunks) {
      const blob = new Blob(chunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 2000);
    }

    return { success: true, filename, downloadedBytes };
  } catch (err) {
    if (writableStream) {
      try { await writableStream.abort(); } catch (_) {}
    }
    throw err;
  }
}

/**
 * Descarga un archivo de vídeo individual con barra de progreso, velocidad y ETA.
 */
async function triggerFileDownload(client, tg, file) {
  if (!client) {
    alert('Cliente de Telegram no disponible para descargar.');
    return;
  }
  if (isMultiPartDownloadFile(file) && !canDownloadMultiPart()) {
    alert(MULTIPART_DOWNLOAD_WARNING);
    return;
  }
  const filename = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
  const taskId = startUploadTask(`Descargando: ${filename}`, 'Conectando con Telegram…', 0);
  // Empieza al momento (no pasa por la cola): la URL solo se puede ver
  setTaskSource(taskId, { url: buildTelegramMessageLink(file) });
  await runFileDownload(client, tg, file, taskId);
}

/**
 * Descarga un archivo en una tarea ya creada de la barra inferior (sola o dentro de una cola).
 */
async function runFileDownload(client, tg, file, taskId, prefix = '') {
  const filename = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
  const totalSize = Number(file.size) || 0;
  const bar = ensureProgressBar();
  setProgressBar(bar, {
    id: taskId,
    title: `Descargando: ${filename}`,
    status: `${prefix}Conectando con Telegram… (${formatBytes(totalSize)})`,
    percent: 0,
  });

  try {
    const res = await downloadTelegramFile(client, tg, file, {
      isCancelled: () => isTaskCancelled(taskId),
      waitIfPaused: () => waitIfPaused(taskId),
      onProgress: (done, total, pct, speedStr, etaStr) => {
        const detailStr = speedStr ? ` · ${speedStr}${etaStr ? ` · Restante: ${etaStr}` : ''}` : '';
        const statusText = `${prefix}${formatBytes(done)} / ${formatBytes(total || totalSize)} (${pct}%)${detailStr}`;
        updateUploadTask(taskId, {
          status: statusText,
          percent: pct,
        });
      },
    });

    if (res?.cancelled || isTaskCancelled(taskId)) {
      updateUploadTask(taskId, { status: 'Descarga cancelada por el usuario', done: true });
      return;
    }

    const savedBytes = res?.downloadedBytes || totalSize;
    setProgressBar(bar, {
      id: taskId,
      title: `Descarga completada: ${filename}`,
      status: `Guardado en tu equipo (${formatBytes(savedBytes)})`,
      percent: 100,
      done: true,
    });
  } catch (err) {
    console.error('[contextMenu] Error descargando archivo', err);
    setProgressBar(bar, {
      id: taskId,
      title: `Error al descargar: ${filename}`,
      status: err.message || String(err),
      percent: 0,
      error: true,
    });
  }
}

/**
 * Descarga una lista de archivos (temporada completa o serie completa): una tarea por episodio en
 * la barra inferior. Se descargan de uno en uno; «Forzar» inicia otro episodio en paralelo.
 */
async function triggerBatchDownload(client, tg, files, batchTitle) {
  if (!client) {
    alert('Cliente de Telegram no disponible para descargar.');
    return;
  }
  if (!Array.isArray(files) || files.length === 0) {
    alert('No hay archivos para descargar.');
    return;
  }
  // Los episodios en partes no se pueden unir fuera de Chrome/Edge de escritorio: se omiten avisando
  if (!canDownloadMultiPart()) {
    const skipped = files.filter(isMultiPartDownloadFile);
    if (skipped.length) {
      files = files.filter(f => !isMultiPartDownloadFile(f));
      alert(`${skipped.length} episodio(s) están guardados en varias partes y se omitirán.\n\n${MULTIPART_DOWNLOAD_WARNING}`);
      if (!files.length) return;
    }
  }

  const count = files.length;
  const queue = createTaskQueue({
    name: 'descargas-lote',
    onCancelled: (taskId) => updateUploadTask(taskId, { status: 'Descarga cancelada por el usuario', error: true }),
    run: ({ file, index }, taskId) => runFileDownload(client, tg, file, taskId, `[${index + 1}/${count}] `),
  });
  files.forEach((file, index) => {
    const filename = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
    const taskId = startUploadTask(`Descargando: ${filename}`, `En cola · ${index + 1} de ${count} (${batchTitle})`, 0);
    const item = { file, index };
    attachFileSource(client, tg, taskId, item);
    queue.enqueue(taskId, item);
  });

  alert(`Se han añadido ${count} episodios de «${batchTitle}» a la cola de descargas.\nSe descargan uno a uno; pulsa «Forzar» en la barra inferior para iniciar otro a la vez.`);
}

/**
 * «🔗 URL» de una descarga en cola: muestra el enlace del mensaje y, mientras espera, deja cambiarlo
 * por otro mensaje (se comprueba en Telegram y se actualizan nombre, tamaño y tipo).
 * Los vídeos guardados en varias partes solo se pueden ver: su enlace es el de la primera parte.
 */
function attachFileSource(client, tg, taskId, item) {
  const multi = isMultiPartDownloadFile(item.file);
  setTaskSource(taskId, {
    url: buildTelegramMessageLink(item.file),
    onSave: multi ? null : async (text, stillQueued) => {
      const cur = item.file;
      const res = await fetchTelegramMessageForLink(client, cur, text, (target) => resolvePeer(client, tg, target));
      if (!stillQueued()) throw new Error('La tarea ya ha salido de la cola: no se ha cambiado el enlace.');
      const next = {
        ...cur,
        messageId: res.messageId,
        fileName: res.fileName,
        captionFileName: res.fileName,
        label: res.fileName,
        size: res.size,
        mimeType: res.mimeType,
      };
      if (!res.same) {
        next.channel = res.peer;
        next.channelId = res.channelId || '';
        next.channelUsername = res.parsed.username || '';
      }
      item.file = next;
      const url = res.parsed.username
        ? `https://t.me/${res.parsed.username}/${res.messageId}`
        : res.same ? buildTelegramMessageLink(next) : `https://t.me/c/${res.parsed.channelId}/${res.messageId}`;
      return { url, title: `Descargando: ${res.fileName}` };
    },
  });
}

/**
 * Abre el mensaje correspondiente en Telegram Web / Desktop vía enlace tg://
 */
function openInTelegram(file) {
  const channelId = String(file.channelId || file.channel?.id || '').split('_top_')[0];
  const cleanId = channelId.replace(/^-100/, '').replace(/^-/, '');
  const messageId = file.messageId;

  if (!cleanId || !messageId) {
    alert('No se pudo determinar el ID del canal o mensaje para abrir en Telegram.');
    return;
  }

  const tgUri = `tg://privatepost?channel=${cleanId}&post=${messageId}`;
  const link = document.createElement('a');
  link.href = tgUri;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => link.remove(), 500);
}

/**
 * Extrae el año de los metadatos TMDB o del archivo con múltiples estrategias.
 */
function extractYear(titleData, file) {
  const meta = titleData?.metadata || file?.metadata || null;
  if (meta?.year) {
    const m = String(meta.year).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.date) {
    const m = String(meta.date).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.release_date || meta?.releaseDate) {
    const m = String(meta.release_date || meta.releaseDate).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (meta?.first_air_date || meta?.firstAirDate) {
    const m = String(meta.first_air_date || meta.firstAirDate).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  if (titleData?.year) return String(titleData.year);
  if (file?.year) return String(file.year);
  if (titleData?.yearHint) return String(titleData.yearHint);
  if (file?.yearHint) return String(file.yearHint);
  if (titleData?.date || file?.date) {
    const m = String(titleData?.date || file?.date).match(/\b((?:19|20)\d{2})\b/);
    if (m) return m[1];
  }
  const cand = [file?.captionFileName, file?.fileName, file?.rawCaption, titleData?.nombre].filter(Boolean).join(' ');
  const m = cand.match(/\b((?:19|20)\d{2})\b/);
  return m ? m[1] : null;
}

/**
 * Helper para detectar temporada y episodio de un string de forma segura.
 */
function parseEpisodeHelper(name = '') {
  return parseEpisode(name);
}

/**
 * Genera el nombre estándar sugerido para el archivo según si es película o serie.
 * - Película: [Nombre de Película] ([año]).ext
 * - Serie: [Nombre de la Serie] - [temporada]x[número de episodio].ext
 */
function isSeriesTitle(titleData, file) {
  // Lo ya identificado (manual, TMDB o caption "Tipo:") manda sobre el canal y el nombre del archivo
  if (file?.identifiedAsMovie || file?.mediaType === 'movie') return false;
  const knownKind = identifiedMediaKind(titleData?.metadata && (!titleData.metadata.fromCaption || titleData.metadata.type) ? titleData.metadata : null);
  if (knownKind === 'movie') return false;
  if (knownKind === 'tv' || file?.mediaType === 'tv') return true;
  const channelCat = String(titleData?.channel?.category || file?.channel?.category || '').trim();
  const isMovieCat = /^pel[ií]culas?$/i.test(channelCat) || /^documental(es)?$/i.test(channelCat);
  if (isMovieCat) return false;
  if (titleData?.tipo === 'pelicula' || titleData?.tipo === 'documental') return false;
  const isSeriesCat = /^series?$/i.test(channelCat);
  if (isSeriesCat || titleData?.tipo === 'serie') return true;
  if (titleData?.metadata?.tipo === 'tv' || titleData?.metadata?.type === 'tv') return true;
  if (file?.season > 0 && file?.episode > 0) return true;
  const origName = file?.fileName || file?.captionFileName || file?.label || '';
  const parsed = parseEpisodeHelper(origName);
  if (parsed.season > 0 || parsed.episode > 0) return true;
  return false;
}

function formatSuggestedFileName(file, titleData) {
  const origName = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mp4`;
  const extMatch = origName.match(/\.([a-zA-Z0-9]{2,5})$/);
  const ext = extMatch ? `.${extMatch[1]}` : '.mp4';
  const cleanBase = origName.replace(/\.([a-zA-Z0-9]{2,5})$/, '').trim();

  const isMovieExplicit = titleData?.tipo === 'pelicula' || titleData?.tipo === 'documental';
  const isSerieExplicit = titleData?.tipo === 'serie';

  const fileSeason = Number(file.season) || 0;
  const fileEpisode = Number(file.episode) || 0;
  const parsedEp = parseEpisodeHelper(origName);
  const hasEp = (fileSeason > 0 || fileEpisode > 0) || (parsedEp.season > 0 || parsedEp.episode > 0);

  const isSerie = isSerieExplicit || (!isMovieExplicit && hasEp);

  if (isSerie) {
    const sName = titleData?.metadata?.name || titleData?.metadata?.title || titleData?.nombre || file.section || cleanBase;
    const season = fileSeason > 0 ? fileSeason : (parsedEp.season > 0 ? parsedEp.season : 1);
    const episode = fileEpisode > 0 ? fileEpisode : (parsedEp.episode > 0 ? parsedEp.episode : 1);
    const epStr = String(episode).padStart(2, '0');
    return `${sName} - ${season}x${epStr}${ext}`;
  }

  // Película o documental: priorizar título/nombre de los metadatos TMDB identificados
  let mName = titleData?.metadata?.title || titleData?.metadata?.name || file?.metadata?.title || file?.metadata?.name || titleData?.nombre;
  let year = extractYear(titleData, file);

  if (!mName) {
    mName = cleanBase.replace(/\s*AÑO\s*\d{4}/i, '').replace(/\b((?:19|20)\d{2})\b/g, '').trim();
  } else if (year) {
    mName = mName.replace(new RegExp(`\\s*[\\(\\[]?${year}[\\)\\]]?\\s*$`, "i"), "").trim();

  }

  if (year) {
    return `${mName} (${year})${ext}`;
  }
  return `${mName}${ext}`;
}

let activeMenuEl = null;
let prevFocusedEl = null;
let activeContextConfig = null;
let contextMenuInitialized = false;

function isEditableTarget(target) {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = String(target.type || 'text').toLowerCase();
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image'].includes(type);
}

/**
 * Detecta la tecla Menú (tres rayas) del mando o la tecla de menú contextual del teclado.
 * IMPORTANTE: keyCode 82 es KEYCODE_MENU en Android, pero en un teclado de PC es la letra «R».
 * Por eso solo se acepta keyCode 82 cuando el navegador NO lo reporta como un carácter imprimible,
 * y nunca mientras se escribe en un campo de texto.
 */
export function isMenuKey(e) {
  if (!e) return false;
  if (e.key === 'ContextMenu' || e.key === 'Menu') return true;
  if (isEditableTarget(e.target)) return false;
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  const isPrintable = typeof e.key === 'string' && e.key.length === 1;
  if (e.keyCode === 82 && !isPrintable && e.code !== 'KeyR') return true;
  if (e.keyCode === 93 && !isPrintable) return true;
  return Boolean(e.key === 'F10' && e.shiftKey);
}

export function isContextMenuOpen() {
  return Boolean(activeMenuEl && document.body.contains(activeMenuEl));
}

export function removeActiveMenu() {
  if (activeMenuEl) {
    activeMenuEl.remove();
    activeMenuEl = null;
    if (prevFocusedEl && typeof prevFocusedEl.focus === 'function' && document.body.contains(prevFocusedEl)) {
      try {
        prevFocusedEl.focus({ preventScroll: true });
        prevFocusedEl.classList.add('dpad-focused');
      } catch (_) {}
    }
    prevFocusedEl = null;
    return true;
  }
  return false;
}

export function openContextMenuForFocusedElement() {
  if (document.querySelector('.player:not([style*="display: none"])') && !document.querySelector('.settings-overlay, .player-tracks-overlay, .player-next-up')) {
    return false;
  }
  let candidate = document.activeElement;
  if (!candidate || candidate === document.body) {
    candidate = document.querySelector('.dpad-focused');
  }
  // En el carrusel el foco está en la pista (.carousel-stage): el elemento es la portada/logo activo
  if (candidate?.closest?.('.carousel-stage')) {
    candidate = candidate.closest('.carousel-stage').querySelector('.carousel-item.is-active') || candidate;
  }
  // Banners de Canales Externos: tienen su propio menú (oncontextmenu)
  const banner = candidate?.closest?.('.ext-channel-banner');
  if (banner) {
    const r = banner.getBoundingClientRect();
    banner.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    }));
    return true;
  }
  let target = candidate?.closest?.('.ep, .lib-card, .carousel-item, .admin-video-row, .detail');
  if (!target) {
    const detailEl = document.querySelector('.detail');
    if (detailEl && detailEl.offsetParent) {
      target = detailEl;
    }
  }
  if (!target) return false;
  return showContextMenuForElement(target, null);
}

export function showContextMenuForElement(sourceEl, coords = null) {
  if (!sourceEl) return false;

  const epEl = sourceEl.closest('.ep');
  const cardEl = sourceEl.closest('.lib-card, .carousel-item');
  const adminRow = sourceEl.closest('.admin-video-row');
  const detailEl = sourceEl.closest('.detail') || (sourceEl.classList?.contains('detail') ? sourceEl : null);

  if (!epEl && !cardEl && !adminRow && !detailEl) return false;

    let targetFile = null;
    let targetTitle = null;
    let titleName = '';
    const config = activeContextConfig || {};
    const internalTitles = (typeof config.getTitles === 'function' ? config.getTitles() : []) || [];
    const externalTitlesList = Array.from(EXT_CHANNEL_TITLES_CACHE?.values?.() || []).flat();
    const allTitles = [...internalTitles, ...externalTitlesList];

    // Título que muestra la ficha abierta (libraryViews.showDetail lo deja en el elemento .detail).
    // Va primero: en canales externos la ficha puede ser una versión suelta o una agrupación
    // con un ID que no existe en la caché del canal, y entonces el menú no aparecía.
    const openDetailEl = detailEl || (epEl ? document.querySelector('.detail') : null);
    const openDetailTitle = openDetailEl?._titleData && Array.isArray(openDetailEl._titleData.archivos) ? openDetailEl._titleData : null;

    if (epEl && openDetailTitle?.archivos.some(f => f.key === epEl.dataset.key)) {
      targetFile = openDetailTitle.archivos.find(f => f.key === epEl.dataset.key);
      targetTitle = openDetailTitle;
      titleName = openDetailTitle.nombre;
    } else if (epEl) {
      const key = epEl.dataset.key;
      for (const t of allTitles) {
        const found = t.archivos?.find(f => f.key === key);
        if (found) {
          targetFile = found;
          targetTitle = t;
          titleName = t.nombre;
          break;
        }
      }
      if (!targetFile) {
        const dEl = document.querySelector('.detail');
        const detailTitleId = dEl?.dataset?.title;
        const dt = allTitles.find(x => String(x.id) === String(detailTitleId)) || dEl?._titleData;
        if (dt) {
          const found = dt.archivos?.find(f => f.key === key || String(f.messageId) === String(epEl.dataset.messageId));
          if (found) {
            targetFile = found;
            targetTitle = dt;
            titleName = dt.nombre;
          }
        }
      }
    } else if (cardEl) {
      const titleId = cardEl.dataset.title;
      let t = (titleId ? allTitles.find(x => String(x.id) === String(titleId)) : null) || cardEl._titleData;
      if (!t && titleId) {
        t = allTitles.find(x => x.archivos?.some(f => f.key === titleId || `${f.channelId || f.channel?.id}:${f.messageId}` === titleId));
      }
      if (!t && titleId && String(titleId).includes(':')) {
        const parts = String(titleId).split(':');
        const chId = parts[0];
        const mId = parts[parts.length - 1];
        t = allTitles.find(x => x.archivos?.some(f => (f.key === titleId) || (String(f.channelId || f.channel?.id || x.channel?.id || x.origen?.channelId || '') === chId && String(f.messageId) === mId)));
      }
      if (t && t.archivos && t.archivos.length > 0) {
        // En tarjetas tomamos el primer archivo (o película principal)
        targetFile = t.archivos[0];
        targetTitle = t;
        titleName = t.nombre;
      }
    } else if (adminRow) {
      const fileCheck = adminRow.querySelector('input[type="checkbox"]');
      const key = fileCheck?.dataset?.key;
      if (key) {
        for (const t of allTitles) {
          const found = t.archivos?.find(f => f.key === key);
          if (found) {
            targetFile = found;
            targetTitle = t;
            titleName = t.nombre;
            break;
          }
        }
      }
      // Fila de «Listar vídeos reenviados»: complementar o construir desde el mensaje escaneado
      const fw = adminRow._forwardedItem;
      if (targetFile && fw?.msg) {
        if (!targetFile.channel && fw.channel) targetFile.channel = fw.channel;
        if (!targetFile.rawCaption && fw.msg.message) {
          targetFile.rawCaption = fw.msg.message;
          targetFile.caption = fw.msg.message;
        }
        if (!targetFile.size && fw.size) targetFile.size = fw.size;
        const capParsed = parseCaption(fw.msg.message || '');
        if (!targetFile.tmdbId && capParsed.tmdbId) targetFile.tmdbId = capParsed.tmdbId;
        if (!targetTitle?.tmdbId && capParsed.tmdbId) targetTitle.tmdbId = capParsed.tmdbId;
      } else if (!targetFile && fw?.msg) {
        const rawCap = fw.msg.message || '';
        const capParsed = parseCaption(rawCap);
        const origBase = String(fw.filename || '').replace(/\.[a-zA-Z0-9]{2,5}$/, '').trim();
        const isGen = /^(?:video|vid|mov|clip|stream|track|input|file|doc|document)?[_\-\s]*\d+$/i.test(origBase) ||
          /^(?:video|input|file|document)$/i.test(origBase) ||
          /^[0-9\-_.]+(?:accion|pelicula|movie|fhd|hd|rip)?$/i.test(origBase);

        let inferredName = fw.filename;
        let inferredYear = null;

        const candToParse = capParsed.fileName || fw.filename;
        const p = extractTitleAndYear(candToParse);
        if (p.title) inferredName = p.title;
        if (p.year) inferredYear = p.year;

        if (isGen) {
          if (rawCap) {
            const cands = extractTitlesFromCaption(rawCap);
            if (cands.length > 0 && cands[0].title) {
              inferredName = cands[0].title;
              if (cands[0].year) inferredYear = cands[0].year;
            } else {
              const firstL = rawCap.trim().split('\n')[0].trim();
              if (firstL && !firstL.includes(':') && firstL.length >= 2) {
                inferredName = firstL;
              }
            }
          }
        }

        targetFile = {
          key: fw.key, messageId: fw.msg.id, channelId: String(fw.channel?.id ?? ''), channel: fw.channel,
          fileName: fw.filename, label: inferredName, size: fw.size, rawCaption: rawCap, caption: rawCap,
          captionFileName: capParsed.fileName || null,
          tmdbId: capParsed.tmdbId || null,
          yearHint: inferredYear,
          year: inferredYear,
        };
        targetTitle = {
          id: fw.key,
          nombre: inferredName,
          tipo: 'pelicula',
          yearHint: inferredYear,
          year: inferredYear,
          archivos: [targetFile],
          channel: fw.channel,
          tmdbId: capParsed.tmdbId || null,
        };
        titleName = inferredName;
      }
    } else if (detailEl) {
      const detailTitleId = detailEl?.dataset?.title;
      const dt = openDetailTitle || allTitles.find(x => String(x.id) === String(detailTitleId));
      if (dt && dt.archivos && dt.archivos.length > 0) {
        targetFile = dt.archivos[0];
        targetTitle = dt;
        titleName = dt.nombre;
      }
    }

    if (targetFile && targetTitle) {
      if (!targetFile.channel && targetTitle.channel) targetFile.channel = targetTitle.channel;
      if (!targetFile.channelId) targetFile.channelId = targetTitle.channel?.id || targetTitle.origen?.channelId;
    }

    if (!targetFile || !targetFile.messageId) return false;

    prevFocusedEl = document.activeElement || document.querySelector('.dpad-focused');
    removeActiveMenu();

    const menu = document.createElement('div');
    menu.className = 'pc-context-menu';
    menu.id = 'pc-context-menu';
    menu.style.cssText = `
      position: fixed;
      z-index: 100000;
      background: #181c24;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 8px;
      box-shadow: 0 10px 25px rgba(0,0,0,0.7);
      min-width: 250px;
      max-width: min(90vw, 360px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      padding: 0.4rem 0;
      font-family: inherit;
      color: #fff;
    `;

    const displayName = targetFile.label || targetFile.fileName || titleName || `Vídeo ${targetFile.messageId}`;
    const sizeStr = formatBytes(targetFile.size);

    const isExt = isExternalTitle(targetTitle) || Boolean(targetFile.channel?.isExternal) || Boolean(targetTitle?.isExternal) || Boolean(targetTitle?._isExternalContext) || Boolean(targetFile.channelId && String(targetFile.channelId).startsWith('ext-'));
    const allMovieFiles = (targetTitle?.archivos && targetTitle.archivos.length > 0) ? targetTitle.archivos : [targetFile];
    const isMovie = targetTitle?.tipo === 'pelicula' || (!targetTitle?.tipo && !targetTitle?.isSaga && !targetFile.season);
    const hasMultipleVersions = isMovie && allMovieFiles.length > 1;
    const isEpClick = Boolean(epEl);
    const isForwardedRow = Boolean(adminRow?.closest?.('#admin-forwarded-content'));

    menu.innerHTML = `
      <div style="padding: 0.5rem 0.9rem 0.4rem; border-bottom: 1px solid rgba(255,255,255,0.1); font-size: 0.8rem; color: #94a3b8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
        <strong style="color: #e2e8f0; display: block; overflow: hidden; text-overflow: ellipsis;">${esc(displayName)}</strong>
        <span>${esc(sizeStr)}</span>
      </div>
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-forward" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s;"><span style="font-size: 1.1rem;">⚡</span><span>${targetTitle?.tipo === 'serie' && (targetTitle?.archivos?.length || 1) > 1 ? 'Enviar serie completa / episodio a tgstorage' : 'Enviar / Subir archivo a canal tgstorage'}</span></div>
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-identify" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s;"><span style="font-size: 1.1rem; color: #c084fc;">✨</span><span>Identificar / Corregir en TMDB</span></div>
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-clear-meta" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #fca5a5;"><span style="font-size: 1.1rem;">🗑️</span><span>Borrar identificación guardada</span></div>
      ${(() => {
        if (isEpClick) {
          const isSeries = targetTitle?.tipo === 'serie';
          const singleLabel = isSeries ? 'Editar caption/datos de este episodio' : 'Editar caption/datos de esta versión';
          let html = `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-edit-caption-single" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #38bdf8;"><span style="font-size: 1.1rem;">📝</span><span>${singleLabel}</span></div>
          `;
          if (allMovieFiles.length > 1) {
            const commonLabel = isSeries ? 'Editar datos comunes de la serie' : 'Editar datos comunes (todas las versiones)';
            html += `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-edit-caption-common" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #7dd3fc;"><span style="font-size: 1.1rem;">📋</span><span>${commonLabel}</span></div>
            `;
          }
          return html;
        } else {
          if (allMovieFiles.length > 1) {
            const isSeries = targetTitle?.tipo === 'serie';
            const commonLabel = isSeries
              ? `Editar datos comunes de la serie (${allMovieFiles.length} eps)`
              : `Editar datos comunes (${allMovieFiles.length} versiones)`;
            return `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-edit-caption-common" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #38bdf8;"><span style="font-size: 1.1rem;">📝</span><span>${commonLabel}</span></div>
            `;
          } else {
            return `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-edit-caption-single" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #38bdf8;"><span style="font-size: 1.1rem;">📝</span><span>Editar caption/datos Telegram</span></div>
            `;
          }
        }
      })()}
      ${(() => {
        if (targetTitle?.tipo === 'serie') {
          const epParsed = parseEpisode(targetFile?.captionFileName || targetFile?.fileName || targetFile?.label || '');
          const seasonNum = (epParsed && Number.isInteger(epParsed.season) && epParsed.season > 0) ? epParsed.season : 1;
          const seasonFiles = (targetTitle?.archivos || []).filter(f => {
            const p = parseEpisode(f.captionFileName || f.fileName || f.label || '');
            return (p && Number.isInteger(p.season) && p.season > 0 ? p.season : 1) === seasonNum;
          });
          const allSeriesFiles = targetTitle?.archivos || [];

          return `
            <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-download" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s;"><span style="font-size: 1.1rem;">⬇️</span><span>Descargar este episodio</span></div>
            ${seasonFiles.length > 1 ? `
              <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-download-season" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #38bdf8;"><span style="font-size: 1.1rem;">📦</span><span>Descargar Temporada ${seasonNum} (${seasonFiles.length} eps)</span></div>
            ` : ''}
            ${allSeriesFiles.length > 1 ? `
              <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-download-series" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; color: #a78bfa;"><span style="font-size: 1.1rem;">🗂️</span><span>Descargar Serie Completa (${allSeriesFiles.length} eps)</span></div>
            ` : ''}
          `;
        } else {
          return `
            <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-download" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s;"><span style="font-size: 1.1rem;">⬇️</span><span>Descargar archivo</span></div>
          `;
        }
      })()}
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-telegram" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s;"><span style="font-size: 1.1rem;">✈️</span><span>Mostrar en Telegram</span></div>
      ${isExt ? (() => {
        if (hasMultipleVersions && isEpClick) {
          const hidden = isExternalFileHiddenSync(targetFile);
          const allHidden = allMovieFiles.every(f => isExternalFileHiddenSync(f));
          return `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-toggle-hidden-single" style="display:flex;align-items:center;gap:.6rem;padding:.6rem .9rem;cursor:pointer;font-size:.9rem;color:${hidden ? '#86efac' : '#fca5a5'};"><span style="font-size:1.1rem;">${hidden ? '👁️' : '🙈'}</span><span>${hidden ? 'Mostrar esta versión' : 'Ocultar solo esta versión'}</span></div>
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-toggle-hidden-all" style="display:flex;align-items:center;gap:.6rem;padding:.6rem .9rem;cursor:pointer;font-size:.9rem;color:${allHidden ? '#86efac' : '#f87171'};border-top:1px solid rgba(255,255,255,.08);"><span style="font-size:1.1rem;">${allHidden ? '👁️' : '🙈'}</span><span>${allHidden ? 'Mostrar película completa' : 'Ocultar película completa'}</span></div>
          `;
        }
        if (hasMultipleVersions) {
          const allHidden = allMovieFiles.every(f => isExternalFileHiddenSync(f));
          return `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-toggle-hidden-all" style="display:flex;align-items:center;gap:.6rem;padding:.6rem .9rem;cursor:pointer;font-size:.9rem;color:${allHidden ? '#86efac' : '#fca5a5'};"><span style="font-size:1.1rem;">${allHidden ? '👁️' : '🙈'}</span><span>${allHidden ? 'Mostrar película completa' : 'Ocultar película completa'}</span></div>
            <div style="padding:.35rem .9rem .2rem;font-size:.72rem;text-transform:uppercase;color:#94a3b8;font-weight:700;border-top:1px solid rgba(255,255,255,.08);margin-top:.25rem;">Ocultar solo una versión:</div>
            ${allMovieFiles.map((f, index) => {
              const hidden = isExternalFileHiddenSync(f);
              const label = f.label || f.fileName || `Versión ${index + 1}`;
              return `<div class="pc-menu-item pc-menu-toggle-version-item" data-focusable tabindex="0" role="button" data-msg-id="${esc(f.messageId)}" data-version-index="${index}" style="display:flex;align-items:center;gap:.5rem;padding:.45rem .9rem;cursor:pointer;font-size:.84rem;color:${hidden ? '#86efac' : '#cbd5e1'};"><span>${hidden ? '👁️' : '🙈'}</span><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${hidden ? 'Mostrar' : 'Ocultar'} ${esc(label)}</span></div>`;
            }).join('')}
          `;
        }
        const targetFiles = allMovieFiles;
        const fullyHidden = targetFiles.every(f => isExternalFileHiddenSync(f));
        const isSeries = targetTitle?.tipo === 'serie' || targetFiles.length > 1;
        const labelText = fullyHidden
          ? (isSeries ? 'Mostrar serie oculta' : 'Mostrar archivo oculto')
          : (isSeries ? 'Ocultar serie ya gestionada' : 'Ocultar archivo ya gestionado');
        return `<div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-toggle-hidden-all" style="display:flex;align-items:center;gap:.6rem;padding:.6rem .9rem;cursor:pointer;font-size:.9rem;color:${fullyHidden ? '#86efac' : '#fca5a5'};"><span style="font-size:1.1rem;">${fullyHidden ? '👁️' : '🙈'}</span><span>${labelText}</span></div>`;
      })() : ''}
      ${isForwardedRow ? `
      <div class="pc-menu-item" data-focusable tabindex="0" role="button" id="pc-menu-forward-delete" style="display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.9rem; cursor: pointer; font-size: 0.9rem; transition: background 0.15s; border-top: 1px solid rgba(255,255,255,0.08);">
        <span style="font-size: 1.1rem;">⚡</span>
        <span>Enviar/Subir &amp; <strong style="color: #ef4444;">BORRAR</strong> a canal tgstorage</span>
      </div>` : ''}
    `;

    // Posicionamiento inteligente para no salir de pantalla (ratón en PC o mando en TV)
    document.body.appendChild(menu);
    const rect = menu.getBoundingClientRect();
    let left = 0;
    let top = 0;

    if (coords && typeof coords.clientX === 'number') {
      left = coords.clientX;
      top = coords.clientY;
    } else {
      const anchorEl = epEl || cardEl || adminRow || detailEl || sourceEl;
      const anchorRect = anchorEl?.getBoundingClientRect?.() || { left: 40, top: 40, width: 200, height: 100, right: 240, bottom: 140 };
      if (anchorRect.right + rect.width + 12 <= window.innerWidth) {
        left = anchorRect.right + 12;
        top = anchorRect.top;
      } else if (anchorRect.left - rect.width - 12 >= 16) {
        left = anchorRect.left - rect.width - 12;
        top = anchorRect.top;
      } else {
        left = Math.max(16, anchorRect.left + (anchorRect.width - rect.width) / 2);
        top = anchorRect.bottom + 8;
      }
    }

    if (left + rect.width > window.innerWidth - 12) {
      left = window.innerWidth - rect.width - 12;
    }
    if (top + rect.height > window.innerHeight - 12) {
      top = window.innerHeight - rect.height - 12;
    }
    menu.style.left = `${Math.max(12, left)}px`;
    menu.style.top = `${Math.max(12, top)}px`;

    menu.querySelectorAll('.pc-menu-item').forEach(item => {
      item.addEventListener('mouseenter', () => {
        item.style.backgroundColor = '#2a3242';
      });
      item.addEventListener('mouseleave', () => {
        item.style.backgroundColor = 'transparent';
      });
      item.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ' || ev.keyCode === 13 || ev.keyCode === 23) {
          ev.preventDefault();
          ev.stopPropagation();
          item.click();
        }
      });
    });

    // Enfocar automáticamente la primera opción al abrir en TV / teclado
    setTimeout(() => {
      const first = menu.querySelector('.pc-menu-item[data-focusable]');
      if (first) {
        first.focus({ preventScroll: true });
        first.classList.add('dpad-focused');
      }
    }, 40);

    menu.querySelector('#pc-menu-forward')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg || (typeof window !== 'undefined' ? window.tg : null);
      const currentClient = currentConfig.client || currentTg?.getClient?.() || (typeof window !== 'undefined' && window.tg?.getClient?.());
      showForwardModal(currentClient, currentTg, targetFile, currentConfig.getChannels, targetTitle, currentConfig.getTitles).catch(err => {
        console.error('[contextMenu] Error en showForwardModal:', err);
        alert('Error al abrir envío a tgstorage: ' + (err.message || String(err)));
      });
    });

    menu.querySelector('#pc-menu-forward-delete')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg || (typeof window !== 'undefined' ? window.tg : null);
      const currentClient = currentConfig.client || currentTg?.getClient?.() || (typeof window !== 'undefined' && window.tg?.getClient?.());
      // Solo este archivo: nunca la serie completa, porque después se borra el original
      const singleTitle = { ...targetTitle, archivos: [targetFile] };
      showForwardModal(currentClient, currentTg, targetFile, currentConfig.getChannels, singleTitle, currentConfig.getTitles, {
        deleteSourceAfter: true,
        onSourceDeleted: (f) => document.dispatchEvent(new CustomEvent('tgv:forwarded-deleted', { detail: { key: f?.key || targetFile.key } })),
      }).catch(err => {
        console.error('[contextMenu] Error en envío con borrado:', err);
        alert('Error al abrir envío a tgstorage: ' + (err.message || String(err)));
      });
    });

    menu.querySelector('#pc-menu-identify')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();
      const currentSync = currentConfig.sync || window.sync;
      const currentProfile = currentConfig.profile;

      showMetadataModal(targetTitle, (updatedMeta) => {
        targetTitle.metadata = updatedMeta;
        targetTitle.nombre = updatedMeta.name || updatedMeta.title || targetTitle.nombre;
        if (targetTitle.archivos && !targetTitle.isSaga) {
          for (const f of targetTitle.archivos) {
            f.metadata = updatedMeta;
            f.tmdbId = updatedMeta.id;
          }
        }
        const cardEl = document.querySelector(`.lib-card[data-title="${esc(targetTitle.id)}"]`);
        if (cardEl) {
          cardEl._titleData = targetTitle;
          const nameEl = cardEl.querySelector(".lib-card-name");
          if (nameEl) nameEl.textContent = updatedMeta.name || updatedMeta.title || targetTitle.nombre;
          const posterEl = cardEl.querySelector(".lib-card-poster");
          const posterUrl = updatedMeta.poster;
          if (posterEl && posterUrl) {
            posterEl.classList.add("has-poster");
            let img = posterEl.querySelector("img.poster-image");
            if (!img) {
              img = document.createElement("img");
              img.className = "poster-image";
              img.alt = updatedMeta.name || updatedMeta.title || "";
              posterEl.prepend(img);
            }
            img.src = posterUrl;
          }
        }
      }, {
        client: currentClient,
        peerOf: currentTg?.peerOf,
        profile: currentProfile,
        sync: currentSync,
      });
    });

    menu.querySelector('#pc-menu-edit-caption-single')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();

      showEditCaptionModal({
        title: targetTitle,
        targetFile,
        allFiles: allMovieFiles,
        initialCommonMode: false,
        client: currentClient,
        tg: currentTg,
        onUpdated: (updatedTitle, updatedFiles) => {
          const cEl = document.querySelector(`.lib-card[data-title="${esc(updatedTitle?.id)}"]`);
          if (cEl && updatedTitle) cEl._titleData = updatedTitle;
        },
      });
    });

    menu.querySelector('#pc-menu-edit-caption-common')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();

      showEditCaptionModal({
        title: targetTitle,
        targetFile: null,
        allFiles: allMovieFiles,
        initialCommonMode: true,
        client: currentClient,
        tg: currentTg,
        onUpdated: (updatedTitle, updatedFiles) => {
          const cEl = document.querySelector(`.lib-card[data-title="${esc(updatedTitle?.id)}"]`);
          if (cEl && updatedTitle) cEl._titleData = updatedTitle;
        },
      });
    });

    menu.querySelector('#pc-menu-clear-meta')?.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      removeActiveMenu();

      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentSync = currentConfig.sync || window.sync;
      const kv = createKV();

      const titleDisplayName = targetTitle?.nombre || displayName;
      if (!confirm(`¿Borrar la identificación guardada de "${titleDisplayName}" tanto de la caché local como del archivo JSON de Telegram?`)) {
        return;
      }

      try {
        const titleId = String(targetTitle?.id || '');
        const channelId = String(targetTitle?.channel?.id || targetFile?.channelId || '');
        const rawChannelId = channelId.replace(/^ext-/, '');
        const extChannelId = rawChannelId ? `ext-${rawChannelId}` : '';

        const keysToDelete = new Set([
          titleId,
          titleId.replace(/^ext-/, ''),
          channelId,
          rawChannelId,
          extChannelId,
        ].filter(Boolean));

        const targetFiles = (targetTitle?.archivos && targetTitle.archivos.length > 0) ? targetTitle.archivos : [targetFile];

        for (const f of targetFiles) {
          if (f.key) keysToDelete.add(String(f.key));
          if (f.messageId) {
            if (channelId) keysToDelete.add(`${channelId}:${f.messageId}`);
            if (rawChannelId) keysToDelete.add(`${rawChannelId}:${f.messageId}`);
            if (extChannelId) keysToDelete.add(`${extChannelId}:${f.messageId}`);
            if (titleId) keysToDelete.add(`${titleId}:${f.messageId}`);
          }
        }

        // 1. Borrar de overrides sincronizados (memoria, IndexedDB y push inmediato a Telegram JSON)
        await removeOverrides(Array.from(keysToDelete), currentSync);

        // 2. Borrar de manual_tmdb:* en IndexedDB
        for (const k of keysToDelete) {
          await kv.del(`manual_tmdb:${k}`).catch(() => {});
        }

        // 3. Borrar de library_v2 metadataMap y limpiar tmdbId de los archivos cacheados
        const lib = await kv.get('library_v2').catch(() => null);
        if (lib) {
          if (lib.metadataMap) {
            for (const k of keysToDelete) {
              delete lib.metadataMap[k];
            }
          }
          if (lib.cache) {
            const chKeys = [channelId, rawChannelId, titleId].filter(Boolean);
            for (const ck of chKeys) {
              if (lib.cache[ck]?.files) {
                for (const f of lib.cache[ck].files) {
                  f.metadata = null;
                  f.tmdbId = null;
                }
              }
            }
          }
          await kv.set('library_v2', lib).catch(() => {});
        }

        // 4. Borrar de la caché de TMDB si hay tmdbId o query
        if (targetTitle?.tmdbId) {
          await kv.del(`tmdb_v2:tv:${targetTitle.tmdbId}`).catch(() => {});
          await kv.del(`tmdb_v2:movie:${targetTitle.tmdbId}`).catch(() => {});
        }
        if (targetTitle?.nombre) {
          const parsed = extractTitleAndYear(targetTitle.nombre);
          const q = (parsed.title || '').toLowerCase();
          const y = targetTitle.yearHint || parsed.year || '';
          if (q) {
            await kv.del(`tmdb_v2:tv:${q}:${y}`).catch(() => {});
            await kv.del(`tmdb_v2:movie:${q}:${y}`).catch(() => {});
            await kv.del(`tmdb_v2:tv:${q}:`).catch(() => {});
            await kv.del(`tmdb_v2:movie:${q}:`).catch(() => {});
          }
        }

        // 5. Limpiar en memoria el título y sus archivos
        if (targetTitle) {
          targetTitle.metadata = null;
          targetTitle.tmdbId = null;
          targetTitle._origImages = {};
          if (targetTitle.channel?.name) {
            targetTitle.nombre = targetTitle.channel.name;
          }
        }

        for (const f of targetFiles) {
          f.metadata = null;
          f.tmdbId = null;
        }

        // 6. Si es canal externo, limpiar también ext_files_{id} en IndexedDB
        if (channelId || rawChannelId) {
          const extKeys = new Set([`ext_files_${channelId}`, `ext_files_${rawChannelId}`, `ext_files_${extChannelId}`].filter(Boolean));
          const targetMsgIds = new Set(targetFiles.map(f => String(f.messageId)));
          for (const extKey of extKeys) {
            const cachedList = await kv.get(extKey).catch(() => null);
            if (Array.isArray(cachedList) && cachedList.length > 0) {
              let changed = false;
              for (const f of cachedList) {
                if (targetMsgIds.has(String(f.messageId))) {
                  f.metadata = null;
                  f.tmdbId = null;
                  changed = true;
                }
              }
              if (changed) {
                await kv.set(extKey, cachedList).catch(() => {});
              }
            }
          }
        }

        // 7. Actualizar la tarjeta visual en el DOM
        const cardEl = document.querySelector(`.lib-card[data-title="${esc(targetTitle?.id)}"]`);
        if (cardEl) {
          cardEl._titleData = targetTitle;
          const nameEl = cardEl.querySelector('.lib-card-name');
          if (nameEl) nameEl.textContent = targetTitle?.nombre || displayName;
          const posterEl = cardEl.querySelector('.lib-card-poster');
          if (posterEl) {
            posterEl.classList.remove('has-poster');
            const img = posterEl.querySelector('img.poster-image');
            if (img) img.remove();
          }
        }

        // 8. Disparar eventos globales para refrescar vistas
        window.dispatchEvent(new CustomEvent('tgvideo:external-hidden-changed', {
          detail: { channelId, messageId: targetFile?.messageId, titleId: targetTitle?.id },
        }));
        window.dispatchEvent(new CustomEvent('tgvideo:metadata-cleared', {
          detail: { titleId: targetTitle?.id, channelId },
        }));

        // 9. Captions releídos de Telegram (sin escanear el canal) y Home rehecha con ellos
        const fresh = await refreshCaptionsFromTelegram(channelId, targetFiles.map(f => f?.messageId)).catch(() => 0);
        currentConfig.reloadHome?.();
        alert(`Identificación guardada eliminada con éxito de la caché local y de Telegram.${fresh ? `\n${fresh} vídeo(s) tenían datos antiguos: se han actualizado con los de Telegram.` : ''}`);
      } catch (err) {
        console.error('[contextMenu] Error borrando identificación', err);
        alert(`Error al borrar identificación: ${err?.message || err}`);
      }
    });

    menu.querySelector('#pc-menu-download')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();
      triggerFileDownload(currentClient, currentTg, targetFile);
    });

    menu.querySelector('#pc-menu-download-season')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();
      const epParsed = parseEpisode(targetFile?.captionFileName || targetFile?.fileName || targetFile?.label || '');
      const seasonNum = (epParsed && Number.isInteger(epParsed.season) && epParsed.season > 0) ? epParsed.season : 1;
      const seasonFiles = (targetTitle?.archivos || []).filter(f => {
        const p = parseEpisode(f.captionFileName || f.fileName || f.label || '');
        return (p && Number.isInteger(p.season) && p.season > 0 ? p.season : 1) === seasonNum;
      });
      triggerBatchDownload(currentClient, currentTg, seasonFiles, `${displayName} - Temporada ${seasonNum}`);
    });

    menu.querySelector('#pc-menu-download-series')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      const currentConfig = activeContextConfig || {};
      const currentTg = currentConfig.tg;
      const currentClient = currentConfig.client || currentTg?.getClient?.();
      triggerBatchDownload(currentClient, currentTg, targetTitle?.archivos || [targetFile], `${displayName} - Serie Completa`);
    });

    menu.querySelector('#pc-menu-telegram')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      openInTelegram(targetFile);
    });

    const toggleExternalFiles = async (files) => {
      const isFullyHidden = files.every(f => isExternalFileHiddenSync(f));
      if (isFullyHidden) await unhideExternalFiles(files);
      else await hideExternalFiles(files);
      window.dispatchEvent(new CustomEvent('tgvideo:external-hidden-changed', {
        detail: {
          channelId: targetFile.channelId || targetFile.channel?.id,
          messageId: targetFile.messageId,
          titleId: targetTitle?.id,
        },
      }));
    };

    menu.querySelector('#pc-menu-toggle-hidden-single')?.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      try { await toggleExternalFiles([targetFile]); }
      catch (err) {
        console.error('[contextMenu] Error al cambiar visibilidad de versión', err);
        alert(`No se pudo actualizar la visibilidad: ${err?.message || err}`);
      }
    });

    menu.querySelector('#pc-menu-toggle-hidden-all')?.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      removeActiveMenu();
      try { await toggleExternalFiles(allMovieFiles); }
      catch (err) {
        console.error('[contextMenu] Error al cambiar visibilidad del archivo externo', err);
        alert(`No se pudo actualizar la visibilidad: ${err?.message || err}`);
      }
    });

    menu.querySelectorAll('.pc-menu-toggle-version-item').forEach((item) => {
      item.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        removeActiveMenu();
        const index = Number(item.dataset.versionIndex);
        const file = allMovieFiles[index];
        if (!file) return;
        try { await toggleExternalFiles([file]); }
        catch (err) {
          console.error('[contextMenu] Error al cambiar visibilidad de versión', err);
          alert(`No se pudo actualizar la visibilidad: ${err?.message || err}`);
        }
      });
    });

    activeMenuEl = menu;
    return true;
}

/**
 * Inicializa el listener global de clic derecho en PC y botón Menú (tres rayas) en Android TV.
 */
export function initContextMenu(config) {
  activeContextConfig = config;
  if (contextMenuInitialized) return;
  contextMenuInitialized = true;

  let touchStartX = 0;
  let touchStartY = 0;
  let longPressTarget = null;
  let longPressTimer = null;
  let isLongPressTriggered = false;
  let suppressNextClick = false;
  let suppressClickTimer = null;
  let lastMenuTriggeredAt = 0;

  const LONG_PRESS_DURATION = 500; // ms requeridos de pulsación sostenida
  const MOVE_TOLERANCE = 10; // px de desplazamiento para no bloquear scroll

  function getContextMenuCandidate(el) {
    if (!el || typeof el.closest !== 'function') return null;
    const banner = el.closest('.ext-channel-banner');
    if (banner) return { type: 'banner', element: banner };

    const standard = el.closest('.ep, .lib-card, .carousel-item, .admin-video-row, .detail');
    if (standard) return { type: 'standard', element: standard };

    const detailEl = document.querySelector('.detail');
    if (detailEl && detailEl.offsetParent && (detailEl.contains(el) || el === detailEl)) {
      return { type: 'standard', element: detailEl };
    }
    return null;
  }

  // Interceptar clicks en fase de captura para no abrir películas/episodios al soltar la pulsación larga
  document.addEventListener('click', (e) => {
    if (suppressNextClick) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      suppressNextClick = false;
      if (suppressClickTimer) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
      return;
    }

    if (activeMenuEl && !activeMenuEl.contains(e.target)) {
      removeActiveMenu();
    }
    const bannerMenu = document.getElementById('banner-context-menu');
    if (bannerMenu && !bannerMenu.contains(e.target)) {
      bannerMenu.remove();
    }
  }, true);

  // Soporte de pulsación larga en iPhone y dispositivos táctiles
  document.addEventListener('touchstart', (e) => {
    const bannerMenu = document.getElementById('banner-context-menu');
    const wasMenuOpen = (activeMenuEl && !activeMenuEl.contains(e.target)) || (bannerMenu && !bannerMenu.contains(e.target));
    if (wasMenuOpen) {
      removeActiveMenu();
      if (bannerMenu) bannerMenu.remove();
      suppressNextClick = true;
      if (suppressClickTimer) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => { suppressNextClick = false; }, 400);
      return;
    }

    if (e.touches.length !== 1) {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      return;
    }

    const candidate = getContextMenuCandidate(e.target);
    if (!candidate) return;

    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    longPressTarget = candidate;
    isLongPressTriggered = false;

    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      isLongPressTriggered = true;
      suppressNextClick = true;
      lastMenuTriggeredAt = Date.now();

      try {
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
          navigator.vibrate(40);
        }
      } catch (_) {}

      const coords = { clientX: touchStartX, clientY: touchStartY };

      if (longPressTarget.type === 'banner') {
        longPressTarget.element.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: coords.clientX,
          clientY: coords.clientY,
        }));
      } else {
        showContextMenuForElement(longPressTarget.element, coords);
      }
    }, LONG_PRESS_DURATION);
  }, { passive: true });

  document.addEventListener('touchmove', (e) => {
    if (!longPressTimer) return;
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;
    if (Math.hypot(dx, dy) > MOVE_TOLERANCE) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    if (isLongPressTriggered) {
      e.preventDefault();
      e.stopPropagation();
      isLongPressTriggered = false;
      if (suppressClickTimer) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => {
        suppressNextClick = false;
      }, 500);
    }
  }, { passive: false });

  document.addEventListener('touchcancel', () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    isLongPressTriggered = false;
  }, { passive: true });

  window.addEventListener('blur', () => removeActiveMenu());
  window.addEventListener('resize', () => removeActiveMenu());

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeMenuEl) {
        e.preventDefault();
        e.stopPropagation();
        removeActiveMenu();
      }
      return;
    }

    if (isMenuKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (activeMenuEl) {
        removeActiveMenu();
      } else {
        openContextMenuForFocusedElement();
      }
    }
  }, true);

  // Tecla Menú (tres rayas) enviada desde la parte nativa de la APK (Fire TV / Android TV)
  window.addEventListener('tgvideo:menukey', () => {
    if (activeMenuEl) {
      removeActiveMenu();
    } else if (document.getElementById('banner-context-menu')) {
      document.getElementById('banner-context-menu').remove();
    } else {
      openContextMenuForFocusedElement();
    }
  });

  document.addEventListener('contextmenu', (e) => {
    if (Date.now() - lastMenuTriggeredAt < 450) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const handled = showContextMenuForElement(e.target, { clientX: e.clientX, clientY: e.clientY });
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  });
}
