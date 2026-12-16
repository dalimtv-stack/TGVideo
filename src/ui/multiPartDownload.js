// src/ui/multiPartDownload.js
// Descarga de vídeos subidos en partes (manifiesto .tgv.json + N partes en Telegram).
// Une las partes en orden y las escribe directamente en disco, por lo que el archivo
// resultante es idéntico al original. Solo es posible donde existe la File System Access API
// (Chrome / Edge de escritorio): en el resto de navegadores todo acabaría en memoria y un
// archivo de varios GB no cabe, así que se avisa al usuario en vez de intentarlo.

import { ensureConnected } from '../core/telegram.js';
import { isAndroidApp } from '../core/platform.js';
import { fetchTelegramChunk, TG_CHUNK } from '../player/tgDownloadPool.js';
import { getLoadProfile } from '../settings/loadMode.js';

const PARALLEL_CHUNKS = 4;

export const MULTIPART_DOWNLOAD_WARNING =
  'Este vídeo está guardado en varias partes.\n\n' +
  'Para descargarlo como un único archivo (ya unido) abre TGVideo en Chrome o Edge de escritorio (Windows, Mac o Linux).\n\n' +
  'Safari, iPhone/iPad, Firefox, Android y la APK no permiten escribir archivos tan grandes directamente en disco.';

export function isMultiPartDownloadFile(file) {
  return Boolean(file?.isMultiPart || (Array.isArray(file?.partIds) && file.partIds.length) || file?.multiPart);
}

/** Chrome / Edge (u otro Chromium) de escritorio con File System Access API. */
export function canDownloadMultiPart() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (isAndroidApp()) return false;
  if (typeof window.showSaveFilePicker !== 'function') return false;
  const uaMobile = navigator.userAgentData?.mobile;
  if (uaMobile === true) return false;
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
  return true;
}

function cleanFileName(file) {
  const raw = file.fileName || file.captionFileName || file.label || `video_${file.messageId}.mkv`;
  return String(raw).replace(/\.tgv\.json$/i, '');
}

async function openSaveTarget(filename, mime) {
  const ext = (filename.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'mkv').toLowerCase();
  const handle = await window.showSaveFilePicker({
    suggestedName: filename,
    types: [{ description: 'Archivo de vídeo', accept: { [mime || 'application/octet-stream']: [`.${ext}`] } }],
  });
  return handle.createWritable();
}

async function readPartEntries(client, peer, file) {
  if (file.multiPart?.parts?.length) return file.multiPart.parts;
  if (Array.isArray(file.partIds) && file.partIds.length) {
    return file.partIds.map((id, idx) => ({ part: idx + 1, messageId: id }));
  }
  const [master] = await client.getMessages(peer, { ids: [file.messageId] });
  if (!master?.media) throw new Error('No se encontró el archivo maestro del vídeo en Telegram.');
  const buffer = await client.downloadMedia(master.media, { workers: 1 });
  let manifest = null;
  try { manifest = JSON.parse(new TextDecoder('utf-8').decode(buffer)); } catch (_) { manifest = null; }
  if (!Array.isArray(manifest?.parts) || !manifest.parts.length) {
    throw new Error('El manifiesto del vídeo fragmentado no contiene la lista de partes.');
  }
  return manifest.parts;
}

async function resolveParts(client, peer, entries) {
  const sorted = [...entries].sort((a, b) => (Number(a.part) || 0) - (Number(b.part) || 0));
  const ids = sorted.map(p => Number(p.messageId)).filter(Boolean);
  const messages = await client.getMessages(peer, { ids });
  return sorted.map((entry, i) => {
    const msg = messages.find(m => m && m.id === Number(entry.messageId)) || null;
    if (!msg?.media) throw new Error(`Falta la parte ${entry.part || i + 1} (mensaje ${entry.messageId}) en Telegram.`);
    const doc = msg.document || msg.media.document;
    const size = Number(doc?.size?.toString?.() || doc?.size || entry.size || 0);
    if (size <= 0) throw new Error(`La parte ${entry.part || i + 1} tiene un tamaño inválido.`);
    return { partNumber: entry.part || i + 1, media: msg.media, size };
  });
}

/**
 * Descarga y une un vídeo fragmentado.
 * @param {object} client  Cliente GramJS
 * @param {Function} getPeer  async () => InputPeer del canal
 * @param {object} file  Entrada de la biblioteca (isMultiPart / partIds)
 * @param {{onProgress?: Function, isCancelled?: Function, waitIfPaused?: Function}} opts
 */
export async function downloadMultiPartFile(client, getPeer, file, { onProgress, isCancelled, waitIfPaused } = {}) {
  if (!canDownloadMultiPart()) throw new Error(MULTIPART_DOWNLOAD_WARNING);
  const filename = cleanFileName(file);
  const mime = file.mimeType || (/\.mp4$|\.m4v$/i.test(filename) ? 'video/mp4' : 'video/x-matroska');
  const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false;

  // El selector debe abrirse antes de cualquier petición de red: Chrome exige que
  // ocurra justo después del clic del usuario.
  let writable;
  try {
    writable = await openSaveTarget(filename, mime);
  } catch (err) {
    if (err?.name === 'AbortError') return { cancelled: true };
    if (err?.name === 'SecurityError' || err?.name === 'NotAllowedError') {
      throw new Error('Chrome no permitió abrir el diálogo de guardado. Descarga este vídeo individualmente desde su menú (no dentro de una temporada/serie completa).');
    }
    throw err;
  }

  try {
    if (typeof ensureConnected === 'function') await ensureConnected(client);
    const peer = await getPeer();
    const entries = await readPartEntries(client, peer, file);
    const parts = await resolveParts(client, peer, entries);
    const totalSize = parts.reduce((sum, p) => sum + p.size, 0);

    let written = 0;
    const startTime = Date.now();
    let lastT = startTime;
    let lastB = 0;
    let speedStr = '';
    let etaStr = '';
    const report = (partIdx) => {
      const now = Date.now();
      const dt = (now - lastT) / 1000;
      if (dt >= 0.75) {
        const speed = (written - lastB) / dt;
        lastT = now; lastB = written;
        speedStr = `${formatBytes(speed)}/s · parte ${partIdx + 1}/${parts.length}`;
        const rem = speed > 0 ? Math.ceil((totalSize - written) / speed) : 0;
        etaStr = rem >= 3600 ? `${Math.floor(rem / 3600)}h ${Math.floor((rem % 3600) / 60)}m`
          : rem >= 60 ? `${Math.floor(rem / 60)}m ${rem % 60}s` : `${rem}s`;
      }
      if (typeof onProgress === 'function') {
        const pct = totalSize > 0 ? Math.min(99, Math.round((written / totalSize) * 100)) : 0;
        onProgress(written, totalSize, pct, speedStr, etaStr);
      }
    };

    for (let p = 0; p < parts.length; p++) {
      const part = parts[p];
      const chunkCount = Math.ceil(part.size / TG_CHUNK);
      const fetchChunk = (idx) => fetchTelegramChunk({
        client, media: part.media, idx, fileSize: part.size, isClosed: cancelled,
        label: `descarga parte ${part.partNumber}`,
      });
      // Ventana de bloques en paralelo, escritos siempre en orden
      const pending = new Map();
      let next = 0;
      const parallel = Math.max(1, Math.min(PARALLEL_CHUNKS, getLoadProfile().partChunks)); // Modo de carga
      const fill = () => {
        while (next < chunkCount && pending.size < parallel) {
          pending.set(next, fetchChunk(next));
          next++;
        }
      };
      fill();
      for (let idx = 0; idx < chunkCount; idx++) {
        if (cancelled()) throw new Error('Descarga cancelada por el usuario');
        const data = await pending.get(idx);
        pending.delete(idx);
        // Pausa (botón «Pausar» o tarea desforzada): no se piden más bloques hasta reanudar
        if (typeof waitIfPaused === 'function') {
          const before = Date.now();
          await waitIfPaused();
          if (Date.now() - before > 500) { lastT = Date.now(); lastB = written; }
          if (cancelled()) throw new Error('Descarga cancelada por el usuario');
        }
        fill();
        if (cancelled()) throw new Error('Descarga cancelada por el usuario');
        const expected = Math.min(TG_CHUNK, part.size - idx * TG_CHUNK);
        if (!data || data.length < expected) {
          throw new Error(`Bloque incompleto en la parte ${part.partNumber} (${data?.length || 0} de ${expected} bytes).`);
        }
        const exact = data.length > expected ? data.subarray(0, expected) : data;
        await writable.write(exact);
        written += exact.length;
        report(p);
      }
    }

    await writable.close();
    return { success: true, filename, downloadedBytes: written };
  } catch (err) {
    try { await writable.abort(); } catch (_) {}
    throw err;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '0 B';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}
